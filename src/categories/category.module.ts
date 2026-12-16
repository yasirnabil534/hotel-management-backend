import { MenuMigration } from './menu-migration';
import { Module } from '@nestjs/common';
import { CategoryController } from './category.controller';
import { CategoryService } from './category.service';
import { CategoryRepository } from './category.repository';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [CategoryController],
  providers: [
    MenuMigration,
    {
      provide: 'ICategoryService',
      useClass: CategoryService,
    },
    {
      provide: 'ICategoryRepository',
      useClass: CategoryRepository,
    },
  ],
  exports: ['ICategoryService', 'ICategoryRepository'],
})
export class CategoryModule {}
