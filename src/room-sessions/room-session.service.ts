import { PrismaService } from '../prisma/prisma.service';
import { BadRequestException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { RoomSession } from '@prisma/client';
import { IRoomService } from '../rooms/room.interface';
import { IRoomSessionRepository, IRoomSessionService } from './room-session.interface';

@Injectable()
export class RoomSessionService implements IRoomSessionService {
  constructor(
    private db: PrismaService,
    @Inject('IRoomSessionRepository')
    private roomSessionRepository: IRoomSessionRepository,
    @Inject(forwardRef(() => 'IRoomService'))
    private roomService: IRoomService,
  ) {}

  async findAll(query?: Record<string, any>): Promise<RoomSession[]> {
    try {
      return await this.roomSessionRepository.findAll(query || {});
    } catch (error) {
      console.error('Error finding all room sessions:', error);
      throw error;
    }
  }

  async findOne(id: string): Promise<RoomSession> {
    try {
      const session = await this.roomSessionRepository.findOne(id);
      if (!session) {
        throw new NotFoundException(`Room session with ID ${id} not found`);
      }
      return session;
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.error(`Error finding room session with id ${id}:`, error);
      throw error;
    }
  }

  async findByRoomId(roomId: string): Promise<RoomSession[]> {
    try {
      return await this.roomSessionRepository.findByRoomId(roomId);
    } catch (error) {
      console.error(`Error finding sessions for room ${roomId}:`, error);
      throw error;
    }
  }

  async pauseSession(sessionId: string, adminId: string): Promise<RoomSession> {
    try {
      const session = await this.findOne(sessionId);
      if(session.bookingId)throw new BadRequestException('Manage access and checkout from the booking');

      if (session.status !== 'active') {
        throw new BadRequestException(`Can only pause active sessions. Current status: ${session.status}`);
      }

      return await this.roomSessionRepository.update(sessionId, {
        status: 'paused',
        pausedAt: new Date(),
        pausedBy: adminId,
      });
    } catch (error) {
      console.error(`Error pausing session with id ${sessionId}:`, error);
      throw error;
    }
  }

  async resumeSession(sessionId: string, adminId: string): Promise<RoomSession> {
    try {
      const session = await this.findOne(sessionId);
      if(session.bookingId)throw new BadRequestException('Manage access and checkout from the booking');

      if (session.status !== 'paused') {
        throw new BadRequestException(`Can only resume paused sessions. Current status: ${session.status}`);
      }

      return await this.roomSessionRepository.update(sessionId, {
        status: 'active',
        resumedAt: new Date(),
      });
    } catch (error) {
      console.error(`Error resuming session with id ${sessionId}:`, error);
      throw error;
    }
  }

  async endSession(sessionId: string, adminId: string): Promise<RoomSession> {
    try {
      const session = await this.findOne(sessionId);
      if(session.bookingId)throw new BadRequestException('Manage access and checkout from the booking');

      if(await this.db.roomBooking.count({where:{roomId:session.roomId,status:{notIn:['checked-out','cancelled']}}}))throw new BadRequestException('Use booking checkout');
      if(await this.db.order.count({where:{roomId:session.roomId,status:{in:['pending','received','in_progress']}}}))throw new BadRequestException('Resolve open orders first');
      if (session.status === 'ended') {
        throw new BadRequestException(`Session is already ended`);
      }

      const updatedSession = await this.roomSessionRepository.update(sessionId, {
        status: 'ended',
        endedAt: new Date(),
        endedBy: adminId,
      });

      await this.db.guestDevice.updateMany({
        where:{roomId:session.roomId,status:{in:['pending','active']}},
        data:{status:'ended'}
      });
      // Set room status to available when session ends
      await this.roomService.update(session.roomId, {
        status: 'available',
      });

      return updatedSession;
    } catch (error) {
      console.error(`Error ending session with id ${sessionId}:`, error);
      throw error;
    }
  }

  async deleteSession(sessionId: string): Promise<RoomSession> {
    try {
      const session = await this.findOne(sessionId);
      if(session.bookingId)throw new BadRequestException('Manage access and checkout from the booking');
      
      if (!session) {
        throw new NotFoundException(`Room session with ID ${sessionId} not found`);
      }

      if(!['pending','ended'].includes(session.status))throw new BadRequestException('End session first');
      return await this.roomSessionRepository.delete(sessionId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.error(`Error deleting session with id ${sessionId}:`, error);
      throw error;
    }
  }

  async getPendingSessions(query?: Record<string, any>): Promise<RoomSession[]> {
    try {
      return await this.roomSessionRepository.findAll({
        ...query,
        status: 'pending',
      });
    } catch (error) {
      console.error('Error finding pending sessions:', error);
      throw error;
    }
  }

  async getActiveSessions(query?: Record<string, any>): Promise<RoomSession[]> {
    try {
      return await this.roomSessionRepository.findAll({
        ...query,
        status: 'active',
      });
    } catch (error) {
      console.error('Error finding active sessions:', error);
      throw error;
    }
  }

  async getPausedSessions(query?: Record<string, any>): Promise<RoomSession[]> {
    try {
      return await this.roomSessionRepository.findAll({
        ...query,
        status: 'paused',
      });
    } catch (error) {
      console.error('Error finding paused sessions:', error);
      throw error;
    }
  }

  async getActiveSessionByRoomId(roomId: string): Promise<RoomSession | null> {
    try {
      const sessions = await this.roomSessionRepository.findByRoomId(roomId);
      return sessions.find(s => s.status === 'active') || null;
    } catch (error) {
      console.error(`Error finding active session for room ${roomId}:`, error);
      throw error;
    }
  }
}
